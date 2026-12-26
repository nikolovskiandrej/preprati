/**
 * Share Files — create an encrypted, temporary package and a QR code / link
 * that someone can open later, even after this page is closed.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { Flight } from '../brand/FlightPath';
import { useConfig } from '../app/config';
import { useLeaveWarning, useNow, useOwnedStore } from '../app/hooks';
import { FlowHeader } from '../features/common/FlowHeader';
import { SelectedFilesPane } from '../features/common/SelectedFilesPane';
import { LivePanel } from '../features/quick/panels';
import { creatorErrorMessage } from '../features/share/messages';
import { useI18n } from '../i18n';
import { CheckCircleIcon, ClockIcon, LinkIcon, LockIcon, SendIcon, TrashIcon } from '../icons';
import { deviceLabel } from '../lib/device';
import { isSecureContextAvailable } from '../lib/env';
import { clearHandedOffFiles, handedOffFiles } from '../lib/handoff';
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  formatSpeed,
  formatTtl,
} from '../lib/format';
import { deleteShare as deleteShareRequest } from '../share/api';
import { ShareCreator, type CreatorState, type ShareLimits } from '../share/creator';
import { forgetOwnedShare, listOwnedShares, type OwnedShare } from '../share/ownedShares';
import { Button, ButtonLink } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Notice } from '../ui/Notice';
import { QrActions } from '../ui/QrActions';
import { QrCode } from '../ui/QrCode';
import { Spinner } from '../ui/Spinner';
import { useToast } from '../ui/Toast';
import styles from './ShareScreen.module.css';

export default function ShareScreen() {
  const { t } = useI18n();
  const { config, status, reload } = useConfig();

  if (!config) {
    return (
      <div>
        <FlowHeader title={t('share.title')} lead={t('share.lead')} />
        {status === 'error' ? (
          <Notice tone="danger" title={t('errors.titles.signaling')} role="alert">
            <p>{t('errors.signalingUnavailable')}</p>
            <Button variant="dark" size="sm" onClick={reload} className={styles.inlineButton}>
              {t('common.retry')}
            </Button>
          </Notice>
        ) : (
          <div className={styles.loading} role="status">
            <Spinner /> <span>{t('common.working')}</span>
          </div>
        )}
      </div>
    );
  }

  if (!config.share.enabled) {
    const reason =
      config.share.reason === 'not-configured'
        ? t('share.unavailableNotConfigured')
        : config.share.reason === 'disabled'
          ? t('share.unavailableDisabled')
          : t('share.unavailableStorage');
    return (
      <div>
        <FlowHeader title={t('share.title')} />
        <div className={styles.unavailable}>
          <Notice tone="warning" title={t('share.unavailableTitle')} role="status">
            <p>{reason}</p>
            {config.share.reason !== 'storage-unavailable' ? (
              <p className={styles.adminHint}>{t('share.adminHint')}</p>
            ) : null}
          </Notice>
          <ButtonLink href="/send" variant="primary" icon={SendIcon}>
            {t('share.useQuick')}
          </ButtonLink>
        </div>
      </div>
    );
  }

  return <ShareCreatorView limits={config.share} linkOrigin={config.linkOrigin ?? null} />;
}

function ShareCreatorView({
  limits,
  linkOrigin,
}: {
  limits: ShareLimits;
  linkOrigin: string | null;
}) {
  const { t, locale } = useI18n();
  const [creator, state] = useOwnedStore<CreatorState, ShareCreator>(() => {
    const store = new ShareCreator(limits, linkOrigin);
    // Files from a Quick Transfer that couldn't connect ("Send as a link instead").
    const handedOff = handedOffFiles();
    if (handedOff.length > 0) store.addFiles(handedOff);
    return store;
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const now = useNow(30_000);

  useEffect(() => {
    creator?.setLimits(limits);
  }, [creator, limits]);

  useEffect(() => {
    if (creator) clearHandedOffFiles();
  }, [creator]);

  const phase = state?.phase ?? 'selecting-files';
  const uploading = phase === 'encrypting' || phase === 'uploading' || phase === 'finalizing';
  useLeaveWarning(uploading);

  if (!creator || !state) return null;

  const ttl = formatTtl(limits.ttlSeconds, locale);
  const editable =
    phase === 'selecting-files' || phase === 'awaiting-confirmation' || phase === 'failed';
  const result = state.result;
  const over = !!result && (phase === 'deleted' || phase === 'expired');
  const ready =
    !!result && (phase === 'ready-to-share' || phase === 'accessed' || phase === 'deleting');

  const progress = state.progress;
  const fraction =
    progress && progress.totalBytes > 0
      ? progress.uploadedBytes / progress.totalBytes
      : phase === 'finalizing'
        ? 1
        : 0;
  const uploadTitle =
    phase === 'encrypting'
      ? t('share.encrypting')
      : phase === 'finalizing'
        ? t('share.finalizing')
        : t('share.uploading');

  // From this device to preprati., where it waits for whoever has the link.
  const flight: Flight = {
    tone: 'link',
    here: 'from',
    from: { name: deviceLabel(), present: true },
    to: { name: t('flight.anyone'), present: false },
    position: ready ? 0.5 : uploading ? fraction / 2 : 0,
    line: over ? 'broken' : 'open',
    kept: !over,
    progress: uploading
      ? { label: uploadTitle, value: fraction, valueText: formatPercent(fraction, locale) }
      : null,
  };

  const errorMessage = state.error ? creatorErrorMessage(state.error, limits, locale) : null;
  const expiryPreview = formatDateTime(now + limits.ttlSeconds * 1000, locale);
  const secure = isSecureContextAvailable();

  const title = over
    ? phase === 'deleted'
      ? t('share.deletedTitle')
      : t('share.expiredTitle')
    : ready
      ? t('share.readyTitle')
      : t('share.title');
  const lead = ready ? t('share.readyLead') : editable ? t('share.lead') : undefined;

  function renderPanel(): { key: string; node: ReactNode } {
    if (!creator || !state) return { key: 'none', node: null };

    if (over) {
      return {
        key: 'over',
        node: (
          <div className={styles.endState}>
            <p className={styles.endText} role="status">
              {phase === 'deleted' ? t('share.deletedBody') : t('share.expiredBody')}
            </p>
            <Button variant="dark" icon={LinkIcon} onClick={() => creator.reset()}>
              {t('share.shareMore')}
            </Button>
          </div>
        ),
      };
    }

    if (ready && result) {
      const opened = state.accessCount > 0;
      return {
        key: 'ready',
        node: (
          <div className={styles.ready}>
            <div className={styles.ticket}>
              <QrCode value={result.url} label={t('qr.alt', { purpose: t('qr.purposeShare') })} />
            </div>
            <div className={styles.infoColumn}>
              <div className={styles.summary}>
                <ul className={styles.facts}>
                  <li>
                    {t('common.files', { count: result.fileCount })} ·{' '}
                    {formatBytes(result.totalBytes, locale)}
                  </li>
                  <li data-testid="share-expiry">
                    {t('share.expires', {
                      date: formatDateTime(result.expiresAt, locale),
                      relative: formatRelative(result.expiresAt, now, locale),
                    })}
                  </li>
                </ul>
                <p
                  className={opened ? `${styles.opened} ${styles.isOpened}` : styles.opened}
                  role="status"
                >
                  {opened ? <CheckCircleIcon size={18} /> : <ClockIcon size={18} />}
                  <span>
                    {opened
                      ? t('share.opened', { count: state.accessCount })
                      : t('share.notOpened')}
                  </span>
                </p>
              </div>
              <QrActions
                url={result.url}
                fileName="preprati-share-qr.png"
                image={{
                  url: result.url,
                  title: t('qr.shareImageTitle'),
                  subtitle: t('qr.shareImageNote', {
                    date: formatDateTime(result.expiresAt, locale),
                    count: result.fileCount,
                  }),
                }}
                shareTitle="preprati."
                shareText={t('qr.shareImageTitle')}
              />
              <div className={styles.linkField}>
                <label htmlFor="share-link" className={styles.linkLabel}>
                  {t('qr.linkLabel')}
                </label>
                <input
                  id="share-link"
                  className={styles.linkInput}
                  value={result.url}
                  readOnly
                  onFocus={(event) => event.currentTarget.select()}
                  data-testid="share-link"
                />
              </div>
              <Notice tone="secure" icon={LockIcon}>
                <p>{t('share.bearerWarning')}</p>
              </Notice>
              <div className={styles.readyActions}>
                <Button
                  variant="danger"
                  icon={TrashIcon}
                  onClick={() => setConfirmDelete(true)}
                  loading={phase === 'deleting'}
                >
                  {phase === 'deleting' ? t('share.deleting') : t('share.deleteShare')}
                </Button>
                <Button variant="ghost" icon={LinkIcon} onClick={() => creator.reset()}>
                  {t('share.shareMore')}
                </Button>
              </div>
              {state.error === 'delete-failed' ? (
                <Notice tone="danger" role="alert">
                  <p>{t('errors.shareDeleteFailed')}</p>
                </Notice>
              ) : null}
            </div>
          </div>
        ),
      };
    }

    if (uploading) {
      return {
        key: 'upload',
        node: (
          <div className={styles.upload} aria-live="polite">
            <div className={styles.uploadHead}>
              <p className={styles.uploadTitle}>{uploadTitle}</p>
              <p className={styles.uploadPercent} aria-hidden="true">
                {formatPercent(fraction, locale)}
              </p>
            </div>
            <p className={styles.uploadMetrics}>
              <span>
                {t('share.uploadProgress', {
                  done: formatBytes(progress?.uploadedBytes ?? 0, locale),
                  total: formatBytes(progress?.totalBytes ?? state.totalBytes, locale),
                })}
              </span>
              {progress?.bytesPerSecond && progress.etaSeconds !== null ? (
                <span>
                  {t('quick.speed', {
                    speed: formatSpeed(progress.bytesPerSecond, locale),
                    eta: formatDuration(progress.etaSeconds, locale),
                  })}
                </span>
              ) : null}
            </p>
            <div>
              <Button
                variant="ghost"
                onClick={() => creator.cancelUpload()}
                disabled={phase === 'finalizing'}
              >
                {t('share.cancelUpload')}
              </Button>
            </div>
          </div>
        ),
      };
    }

    return {
      key: 'select',
      node: (
        <div className={styles.later}>
          <div>
            <h2 className={styles.laterTitle}>{t('share.noticeTitle')}</h2>
            <p className={styles.laterBody}>{t('share.noticeBody')}</p>
          </div>
          {!secure ? (
            <Notice tone="warning" role="alert">
              <p>{t('errors.unsupportedSecure')}</p>
            </Notice>
          ) : null}
          {errorMessage ? (
            <Notice
              tone="danger"
              title={phase === 'failed' ? t('errors.titles.share') : undefined}
              role="alert"
            >
              <p>{t(errorMessage.key, errorMessage.values)}</p>
            </Notice>
          ) : null}
          <Button
            variant="primary"
            size="lg"
            icon={LinkIcon}
            onClick={() => creator.requestConfirmation()}
            disabled={!secure}
            fullWidth
          >
            {phase === 'failed' ? t('common.retry') : t('share.continue')}
          </Button>
        </div>
      ),
    };
  }

  const panel = renderPanel();

  return (
    <div>
      <FlowHeader title={title} lead={lead} />
      <div className={editable ? styles.workspace : styles.solo}>
        {editable ? (
          <SelectedFilesPane
            key="files"
            title={t('quick.yourFiles')}
            files={state.files}
            onAdd={(files) => creator.addFiles(files)}
            onRemove={(id) => creator.removeFile(id)}
            locked={!editable}
            maxFileBytes={limits.maxFileBytes}
          >
            <p className={styles.limits}>
              {t('share.limits', {
                files: t('common.files', { count: limits.maxFiles }),
                size: formatBytes(limits.maxPackageBytes, locale),
                ttl,
              })}
            </p>
          </SelectedFilesPane>
        ) : null}

        {/* One panel throughout, so the plane flies on instead of starting over. */}
        <LivePanel key="panel" stateKey={panel.key} flight={flight}>
          {panel.node}
        </LivePanel>
      </div>

      {editable ? <OwnedSharesList /> : null}

      <Dialog
        open={phase === 'awaiting-confirmation'}
        onClose={() => creator.cancelConfirmation()}
        title={t('share.confirmTitle')}
        footer={
          <>
            <Button variant="ghost" onClick={() => creator.cancelConfirmation()}>
              {t('common.back')}
            </Button>
            <Button
              variant="primary"
              icon={LockIcon}
              onClick={() => void creator.confirm()}
              data-autofocus
            >
              {t('share.confirmAction')}
            </Button>
          </>
        }
      >
        <p>
          <strong>
            {t('share.confirmBody', {
              count: state.files.length,
              size: formatBytes(state.totalBytes, locale),
              date: expiryPreview,
              ttl,
            })}
          </strong>
        </p>
        <p>{t('share.confirmBearer')}</p>
        <p>{t('share.confirmServer')}</p>
      </Dialog>

      <Dialog
        open={ready && confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={t('share.deleteConfirmTitle')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger-solid"
              icon={TrashIcon}
              data-autofocus
              onClick={() => {
                setConfirmDelete(false);
                void creator.deleteShare();
              }}
            >
              {t('share.deleteConfirmAction')}
            </Button>
          </>
        }
      >
        <p>{t('share.deleteConfirmBody')}</p>
      </Dialog>
    </div>
  );
}

/** Earlier shares created in this browser, so their owner can still delete them. */
function OwnedSharesList() {
  const { t, locale } = useI18n();
  const { notify } = useToast();
  const [shares, setShares] = useState<OwnedShare[]>(() => listOwnedShares());
  const [busy, setBusy] = useState<string | null>(null);
  const now = useNow(60_000);
  if (shares.length === 0) return null;

  const remove = async (share: OwnedShare) => {
    setBusy(share.id);
    try {
      await deleteShareRequest(share.id, share.ownerToken);
      forgetOwnedShare(share.id);
      setShares(listOwnedShares());
    } catch {
      notify({ tone: 'error', message: t('errors.shareDeleteFailed') });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={styles.owned} aria-labelledby="owned-title">
      <h2 id="owned-title" className={styles.ownedTitle}>
        {t('share.previousTitle')}
      </h2>
      <ul className={styles.ownedList}>
        {shares.map((share) => (
          <li key={share.id}>
            <span>
              {t('share.previousItem', {
                count: share.fileCount,
                size: formatBytes(share.totalBytes, locale),
                relative: formatRelative(share.expiresAt, now, locale),
              })}
            </span>
            <Button
              variant="quiet"
              size="sm"
              icon={TrashIcon}
              loading={busy === share.id}
              onClick={() => void remove(share)}
              aria-label={t('share.previousDelete', {
                date: formatDateTime(share.createdAt, locale),
              })}
            >
              {t('share.deleteShare')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
