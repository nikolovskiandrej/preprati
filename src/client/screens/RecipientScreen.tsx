/**
 * Shared package page (/s/<id>#<key>). Fetches the encrypted package,
 * decrypts the file list in the browser and saves verified files.
 *
 * Opened in an app's built-in browser (a link tapped in Instagram, say),
 * it first offers to continue in the phone's own browser, which can save
 * files; nothing is fetched until the person decides.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'wouter';
import type { Flight } from '../brand/FlightPath';
import { useLocationHash, useNow, useOwnedStore } from '../app/hooks';
import { InAppBrowserGate, useInAppBrowserGate } from '../features/common/InAppBrowserGate';
import { LivePanel } from '../features/quick/panels';
import { isRetryable, RETRIEVER_MESSAGES } from '../features/share/messages';
import { useI18n } from '../i18n';
import { CheckIcon, DownloadIcon, LockIcon, RetryIcon } from '../icons';
import { deviceLabel } from '../lib/device';
import { formatBytes, formatDateTime, formatPercent, formatRelative } from '../lib/format';
import { ShareRetriever, type RetrieverState } from '../share/retriever';
import { Button } from '../ui/Button';
import { FileListFrame, FileRow } from '../ui/FileRow';
import { Notice } from '../ui/Notice';
import { ProgressBar } from '../ui/ProgressBar';
import { Spinner } from '../ui/Spinner';
import styles from './RecipientScreen.module.css';

/**
 * Every state of this page shares one frame: the flight path from preprati.
 * to this device, and the content under it.
 */
function Frame({
  stateKey,
  position = 0,
  broken = false,
  busy = false,
  children,
  after,
}: {
  stateKey: string;
  /** How much of the files has arrived on this device, 0–1. */
  position?: number;
  broken?: boolean;
  busy?: boolean;
  children: ReactNode;
  after?: ReactNode;
}) {
  const { t } = useI18n();
  const flight: Flight = {
    tone: 'receive',
    stored: true,
    here: 'to',
    from: {
      name: t('common.brand'),
      present: !broken,
      side: t('flight.encrypted'),
    },
    to: { name: deviceLabel(), present: true },
    position,
    line: broken ? 'broken' : position >= 1 ? 'landed' : 'open',
  };
  return (
    <div className={styles.page}>
      <LivePanel stateKey={stateKey} flight={flight}>
        <div className={styles.content} aria-busy={busy || undefined}>
          {children}
        </div>
      </LivePanel>
      {after}
    </div>
  );
}

export default function RecipientScreen({ params }: { params: { id: string } }) {
  const gate = useInAppBrowserGate();
  if (gate.browser && gate.open) {
    return (
      <Frame stateKey="in-app">
        <InAppBrowserGate browser={gate.browser} onStay={gate.stay} />
      </Frame>
    );
  }
  return <SharedFiles id={params.id} inAppBrowser={!!gate.browser} />;
}

/** `inAppBrowser`: saving falls back to the share sheet, and says it may not work. */
function SharedFiles({ id, inAppBrowser }: { id: string; inAppBrowser: boolean }) {
  const { t, locale } = useI18n();
  // The key lives in the fragment; editing it in an open tab re-opens the package.
  const hash = useLocationHash();
  const [retriever, state] = useOwnedStore<RetrieverState, ShareRetriever>(() => {
    const instance = new ShareRetriever(id, hash);
    void instance.open();
    return instance;
  }, [id, hash]);
  const now = useNow(60_000);

  const phase = state?.phase ?? 'opening-share';
  // The sender's upload hasn't finished: look again, less often the longer it takes.
  const notReady = phase === 'failed' && state?.error === 'not-ready';
  const [checks, setChecks] = useState(0);
  // Re-checks pass through "opening" again; keep showing the wait instead of flickering.
  const showWaiting =
    notReady || (checks > 0 && (phase === 'opening-share' || phase === 'fetching-package'));
  useEffect(() => {
    if (!notReady || !retriever) return;
    const timer = setTimeout(
      () => {
        setChecks((n) => n + 1);
        void retriever.open();
      },
      Math.min(3_000 * 2 ** Math.floor(checks / 5), 15_000),
    );
    return () => clearTimeout(timer);
  }, [notReady, retriever, checks]);

  if (showWaiting) {
    return (
      <Frame stateKey="waiting" busy>
        <h1 className={styles.title}>{t('recipient.notReadyTitle')}</h1>
        <p className={styles.status} role="status">
          <Spinner size={20} />
          <span>{t('recipient.notReadyBody')}</span>
        </p>
        <p className={styles.privacy}>{t('recipient.notReadyHint')}</p>
      </Frame>
    );
  }

  if (
    !retriever ||
    !state ||
    phase === 'opening-share' ||
    phase === 'fetching-package' ||
    phase === 'decrypting'
  ) {
    return (
      <Frame stateKey="loading" busy>
        <h1 className={styles.title}>{t('recipient.titleLoading')}</h1>
        <p className={styles.status} role="status">
          <Spinner size={20} />
          <span>
            {phase === 'decrypting' ? t('recipient.decrypting') : t('recipient.fetching')}
          </span>
        </p>
      </Frame>
    );
  }

  if (phase === 'failed' && state.error) {
    const code = state.error;
    return (
      <Frame stateKey="failed" broken after={<Cta />}>
        <h1 className={styles.title}>{t('errors.titles.shareLink')}</h1>
        <p className={styles.errorText} role="alert">
          {t(RETRIEVER_MESSAGES[code])}
        </p>
        <div className={styles.actions}>
          {isRetryable(code) ? (
            <Button variant="dark" icon={RetryIcon} onClick={() => void retriever.open()}>
              {t('common.retry')}
            </Button>
          ) : null}
        </div>
      </Frame>
    );
  }

  const files = state.files;
  const zip = state.zip;
  const save = { preferShare: inAppBrowser };
  const anyReady = zip.status === 'ready' || files.some((file) => file.status === 'ready');
  const anyRequested =
    zip.status === 'requested' || files.some((file) => file.status === 'requested');
  // How much has landed: decrypted files are on this device, whether saved yet or not.
  const landed = files.reduce(
    (sum, file) =>
      sum +
      file.size *
        (file.status === 'downloading'
          ? file.progress
          : file.status === 'idle' || file.status === 'failed'
            ? 0
            : 1),
    0,
  );
  const arrived = state.totalBytes > 0 ? landed / state.totalBytes : 0;
  const zipped =
    zip.status === 'preparing'
      ? zip.progress
      : zip.status === 'idle' || zip.status === 'failed'
        ? 0
        : 1;
  return (
    <Frame stateKey="files" position={Math.max(arrived, zipped)} after={<Cta />}>
      <h1 className={styles.title}>{t('recipient.title', { count: files.length })}</h1>
      <p className={styles.meta}>
        <span>{formatBytes(state.totalBytes, locale)}</span>
        {state.expiresAt ? (
          <span>
            {t('common.expiresAt', { date: formatDateTime(state.expiresAt, locale) })} (
            {formatRelative(state.expiresAt, now, locale)})
          </span>
        ) : null}
      </p>

      <div className={styles.list}>
        <FileListFrame label={t('recipient.title', { count: files.length })} saves>
          {files.map((file) => {
            const downloading = file.status === 'downloading';
            return (
              <FileRow
                key={file.index}
                name={file.name}
                type={file.type}
                meta={
                  file.status === 'failed' && file.error ? (
                    <span className={styles.fileError}>{t(RETRIEVER_MESSAGES[file.error])}</span>
                  ) : downloading ? (
                    `${formatBytes(file.size, locale)} · ${t('recipient.downloading')} ${formatPercent(file.progress, locale)}`
                  ) : (
                    formatBytes(file.size, locale)
                  )
                }
                progress={
                  downloading ? (
                    <ProgressBar
                      value={file.progress}
                      label={t('recipient.downloadName', { name: file.name })}
                      size="sm"
                    />
                  ) : undefined
                }
                action={
                  <Button
                    // One filled action: "Download all" leads when there are several.
                    variant={
                      files.length > 1 || file.status === 'requested' || file.status === 'shared'
                        ? 'ghost'
                        : 'primary'
                    }
                    size="sm"
                    icon={
                      file.status === 'shared'
                        ? CheckIcon
                        : file.status === 'failed'
                          ? RetryIcon
                          : DownloadIcon
                    }
                    loading={downloading}
                    onClick={() => void retriever.downloadFile(file.index, save)}
                    aria-label={
                      file.status === 'idle' || file.status === 'downloading'
                        ? t('recipient.downloadName', { name: file.name })
                        : t('recipient.saveName', { name: file.name })
                    }
                  >
                    {file.status === 'ready'
                      ? t('recipient.save')
                      : file.status === 'requested'
                        ? t('recipient.saveAgain')
                        : file.status === 'shared'
                          ? t('recipient.shared')
                          : file.status === 'failed'
                            ? t('common.retry')
                            : t('recipient.download')}
                  </Button>
                }
              />
            );
          })}
        </FileListFrame>
      </div>

      {files.length > 1 ? (
        <div className={styles.all}>
          <Button
            variant={zip.status === 'requested' || zip.status === 'shared' ? 'ghost' : 'primary'}
            size="lg"
            icon={zip.status === 'shared' ? CheckIcon : DownloadIcon}
            loading={zip.status === 'preparing'}
            onClick={() => void retriever.downloadAll(save)}
            fullWidth
          >
            {zip.status === 'preparing'
              ? t('recipient.preparingAll', { percent: formatPercent(zip.progress, locale) })
              : zip.status === 'ready'
                ? t('recipient.saveAll')
                : zip.status === 'requested'
                  ? t('recipient.saveAllAgain')
                  : zip.status === 'shared'
                    ? t('recipient.shared')
                    : t('recipient.downloadAll')}
          </Button>
          {zip.status === 'preparing' ? (
            <ProgressBar value={zip.progress} label={t('recipient.downloadAll')} size="sm" />
          ) : null}
          {zip.status === 'failed' && zip.error ? (
            <Notice tone="danger" role="alert">
              <p>{t(RETRIEVER_MESSAGES[zip.error])}</p>
            </Notice>
          ) : null}
        </div>
      ) : null}

      {anyReady || anyRequested || inAppBrowser ? (
        <div className={styles.hints} role="status">
          {anyReady ? <p>{t('recipient.readyHint')}</p> : null}
          {anyRequested ? <p>{t('recipient.requestedHint')}</p> : null}
          {inAppBrowser ? <p>{t('inApp.saveHint')}</p> : null}
        </div>
      ) : null}

      <p className={styles.privacy}>
        <LockIcon size={16} />
        <span>{t('recipient.privacy')}</span>
      </p>
    </Frame>
  );
}

function Cta() {
  const { t } = useI18n();
  return (
    <p className={styles.cta}>
      {t('recipient.cta')}{' '}
      <Link href="/" className={styles.ctaLink}>
        {t('recipient.ctaLink')}
      </Link>
    </p>
  );
}
