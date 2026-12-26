/**
 * The flight path: where the files are, on a line from here to there.
 *
 * The plane is the brand mark itself, turned to fly level, with its loop
 * trailing behind. Position on the line is position of the files: at the
 * sending device, kept on preprati. (a stored copy, ready to be fetched),
 * on the way, or landed on the other device. The line ahead is dashed until
 * the two devices are linked, and broken when the link is lost. It never
 * says how the files travel (directly or otherwise).
 *
 * While something is moving, the line is the progress bar.
 */
import { m, useReducedMotion, useSpring, useTransform } from 'motion/react';
import { useEffect } from 'react';
import { useI18n } from '../i18n';
import { CompactMark } from './Logo';
import styles from './FlightPath.module.css';

/** Whose side the files are on: sending, receiving, or a link for later. */
export type FlightTone = 'send' | 'receive' | 'link';

/** One end of the line. `side` overrides the "Here" / "There" under its name. */
export interface FlightEnd {
  name: string;
  present: boolean;
  side?: string;
}

export interface Flight {
  tone: FlightTone;
  /** Which end of the line is this device. */
  here: 'from' | 'to';
  from: FlightEnd;
  to: FlightEnd;
  /** How far along the line the files are, 0–1. */
  position: number;
  line: 'open' | 'linked' | 'flying' | 'landed' | 'broken';
  /** The stored copy's station, half way. */
  kept?: boolean;
  /** The files come from a stored link: the route sits on peach, as for sharing. */
  stored?: boolean;
  /** Set while files are moving: the line then reports progress. */
  progress?: { label: string; value: number; valueText: string } | null;
}

export function FlightPath({ flight }: { flight: Flight }) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const target = Math.min(1, Math.max(0, Number.isFinite(flight.position) ? flight.position : 0));
  const spring = useSpring(target, { stiffness: 110, damping: 24, mass: 0.7 });
  useEffect(() => {
    if (reduce) spring.jump(target);
    else spring.set(target);
  }, [target, reduce, spring]);
  const left = useTransform(spring, (value) => `${value * 100}%`);
  const { progress, kept, from, to, here } = flight;

  return (
    <div
      className={styles.flight}
      data-tone={flight.tone}
      data-line={flight.line}
      data-link={flight.tone === 'link' || flight.stored || undefined}
    >
      <div className={styles.course}>
        <div
          className={styles.track}
          {...(progress
            ? {
                role: 'progressbar',
                'aria-label': progress.label,
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-valuenow': Math.round(Math.min(1, Math.max(0, progress.value)) * 100),
                'aria-valuetext': progress.valueText,
              }
            : { 'aria-hidden': true })}
        >
          <span className={styles.ahead} />
          <m.span className={styles.flown} style={{ scaleX: spring }} />
          <span className={styles.stop} data-at="from" data-present={from.present || undefined} />
          {kept ? (
            <span className={styles.station} data-reached={target >= 0.5 || undefined} />
          ) : null}
          <span className={styles.stop} data-at="to" data-present={to.present || undefined} />
          <m.span className={styles.plane} style={{ left }}>
            <CompactMark size={40} color="currentColor" className={styles.mark} />
          </m.span>
        </div>
      </div>
      <div className={styles.ends} aria-hidden="true">
        <p className={styles.end}>
          <span className={styles.name}>{from.name}</span>
          <span className={styles.side}>
            {from.side ?? (here === 'from' ? t('flight.here') : t('flight.there'))}
          </span>
        </p>
        {kept ? (
          <p className={`${styles.end} ${styles.middle}`}>
            <span className={styles.name}>{t('common.brand')}</span>
            <span className={styles.side}>{t('flight.encrypted')}</span>
          </p>
        ) : null}
        <p className={`${styles.end} ${styles.last}`}>
          <span className={styles.name}>{to.name}</span>
          <span className={styles.side}>
            {to.side ?? (here === 'to' ? t('flight.here') : t('flight.there'))}
          </span>
        </p>
      </div>
    </div>
  );
}
