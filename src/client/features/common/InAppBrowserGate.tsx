/**
 * Shown before a page receives files inside an app's built-in browser
 * (Instagram, Facebook, TikTok…), which can't save files: one tap opens the
 * same page — fragment and all — in the phone's own browser where the
 * platform allows it, the app's menu does it everywhere, and "Copy link"
 * covers the rest. Nothing has joined or downloaded yet, so the real browser
 * gets the transfer to itself. People can still carry on here.
 */
import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { CopyIcon, GlobeIcon } from '../../icons';
import { copyText } from '../../lib/clipboard';
import { detectInAppBrowser, externalBrowserUrl, type InAppBrowser } from '../../lib/inAppBrowser';
import { Button, buttonClass } from '../../ui/Button';
import { useToast } from '../../ui/Toast';
import styles from './InAppBrowserGate.module.css';

/** The in-app browser this page runs in (if any), and whether the person chose to stay. */
const STAY_KEY = 'preprati.inAppStay';

export function useInAppBrowserGate(): {
  browser: InAppBrowser | null;
  open: boolean;
  stay: () => void;
} {
  const browser = useMemo(() => detectInAppBrowser(), []);
  // Remembered for this tab: a live link that moves on to its stored copy doesn't ask twice.
  const [stayed, setStayed] = useState(() => {
    try {
      return sessionStorage.getItem(STAY_KEY) === '1';
    } catch {
      return false;
    }
  });
  const stay = () => {
    try {
      sessionStorage.setItem(STAY_KEY, '1');
    } catch {
      // Storage unavailable: remembered for this page only.
    }
    setStayed(true);
  };
  return { browser, open: !!browser && !stayed, stay };
}

export function InAppBrowserGate({
  browser,
  onStay,
}: {
  browser: InAppBrowser;
  onStay: () => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();
  // The whole URL: a share link's key lives in the fragment.
  const url = typeof window === 'undefined' ? '' : window.location.href;
  const external = externalBrowserUrl(url, browser);
  const copy = async () => {
    const result = await copyText(url);
    notify(
      result.ok
        ? { tone: 'success', message: t('inApp.copied') }
        : { tone: 'error', message: t('qr.copyLinkFailed') },
    );
  };

  return (
    <div className={styles.gate}>
      <div className={styles.head} role="alert">
        <div>
          <p className={styles.title}>{t('inApp.title')}</p>
          <p className={styles.body}>
            {browser.app ? t('inApp.bodyNamed', { app: browser.app }) : t('inApp.bodyUnnamed')}
          </p>
        </div>
      </div>
      <div className={styles.buttons}>
        {external ? (
          // A plain link: the app's browser hands intent:/x-safari- links to the system.
          <a
            href={external}
            className={buttonClass({ variant: 'primary', size: 'lg' })}
            data-testid="open-in-browser"
          >
            <GlobeIcon size={20} />
            <span>{t('inApp.open')}</span>
          </a>
        ) : null}
        <Button
          variant={external ? 'ghost' : 'primary'}
          size="lg"
          icon={CopyIcon}
          onClick={() => void copy()}
        >
          {t('inApp.copy')}
        </Button>
      </div>
      <p className={styles.steps}>
        {browser.os === 'ios'
          ? t('inApp.stepsIos')
          : browser.os === 'android'
            ? t('inApp.stepsAndroid')
            : t('inApp.stepsOther')}
      </p>
      <div className={styles.stay}>
        <Button variant="quiet" onClick={onStay}>
          {t('inApp.stay')}
        </Button>
        <p className={styles.note}>{t('inApp.stayNote')}</p>
      </div>
    </div>
  );
}
