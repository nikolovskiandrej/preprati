/**
 * Home. The send action sits on its own surface with the brand plane, whose
 * trail starts at the button: from here to there. Receiving sits beside it,
 * under the headline; sharing a link follows. Files dropped anywhere in Quick
 * Transfer go straight to Send.
 */
import { useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useLocation } from 'wouter';
import { normalizePairingCode, PAIRING_CODE_PATTERN } from '../../shared/constants';
import { useConfig } from '../app/config';
import { HeroMark } from '../brand/HeroMark';
import { useI18n } from '../i18n';
import { ConnectionIcon, LinkIcon, LockIcon, ReceiveIcon, SendIcon, ShieldIcon } from '../icons';
import { formatTtl } from '../lib/format';
import { handOffFiles } from '../lib/handoff';
import { Button, ButtonLink } from '../ui/Button';
import styles from './HomeScreen.module.css';

const hasFiles = (event: DragEvent) => [...event.dataTransfer.types].includes('Files');

export function HomeScreen({ introActive = false }: { introActive?: boolean }) {
  const { t, locale } = useI18n();
  const { config } = useConfig();
  const [, navigate] = useLocation();
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const codeId = useId();
  const codeErrorId = useId();
  const quickId = useId();
  const laterId = useId();

  const ttl = config ? formatTtl(config.share.ttlSeconds, locale) : null;

  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizePairingCode(code);
    if (!PAIRING_CODE_PATTERN.test(normalized)) {
      setCodeError(true);
      return;
    }
    navigate(`/j/${normalized}`);
  };

  const drag = {
    onDragEnter: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const files = [...event.dataTransfer.files];
      if (files.length === 0) return;
      handOffFiles(files);
      navigate('/send');
    },
  };

  return (
    <div className={`container ${styles.page}`}>
      <section
        className={styles.hero}
        aria-labelledby={quickId}
        data-dragging={dragging || undefined}
        {...drag}
      >
        <div className={styles.intro}>
          <h1 className={styles.title}>
            {t('home.title')}
            <span className={styles.period}>.</span>
          </h1>
          <p className={styles.lead}>{t('home.lead')}</p>
        </div>

        <div className={styles.stage}>
          <div className={styles.launch}>
            <div className={styles.sky} aria-hidden="true">
              {/* The frame holds the room; the plane waits for the intro to hand over. */}
              <div className={styles.flight}>
                {introActive ? null : <HeroMark className={styles.mark} />}
              </div>
            </div>
            <div className={styles.go}>
              <ButtonLink
                href="/send"
                variant="primary"
                size="lg"
                icon={SendIcon}
                className={styles.sendButton}
              >
                {t('home.quick.send')}
              </ButtonLink>
              <p className={styles.dropHint} aria-live="polite">
                {dragging ? t('files.dropActive') : t('home.dropHint')}
              </p>
            </div>
          </div>
          <div className={styles.about}>
            <h2 id={quickId} className={styles.aboutTitle}>
              {t('home.quick.title')}
            </h2>
            <p className={styles.aboutTag}>{t('home.quick.tag')}</p>
            <p className={styles.aboutBody}>{t('home.quick.body')}</p>
          </div>
        </div>

        <div className={styles.receive}>
          <h2 className={styles.ask}>{t('home.receiveTitle')}</h2>
          <ButtonLink href="/receive" variant="surface" size="lg" icon={ReceiveIcon} fullWidth>
            {t('home.quick.receive')}
          </ButtonLink>
          <form className={styles.codeForm} onSubmit={submitCode} noValidate>
            <label htmlFor={codeId} className={styles.codeLabel}>
              {t('home.quick.haveCode')}
            </label>
            <div className={styles.codeRow}>
              <input
                id={codeId}
                className={styles.codeInput}
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  setCodeError(false);
                }}
                placeholder={t('home.quick.codePlaceholder')}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                inputMode="text"
                maxLength={12}
                aria-invalid={codeError || undefined}
                aria-describedby={codeError ? codeErrorId : undefined}
              />
              <Button type="submit" variant="surface" className={styles.codeButton}>
                {t('home.quick.join')}
              </Button>
            </div>
            {codeError ? (
              <p id={codeErrorId} className={styles.codeError} role="alert">
                {t('home.quick.codeInvalid')}
              </p>
            ) : null}
          </form>
        </div>
      </section>

      <section className={styles.later} aria-labelledby={laterId}>
        <span className={styles.laterGlyph} aria-hidden="true">
          <LinkIcon size={24} />
        </span>
        <div className={styles.laterHead}>
          <h2 id={laterId} className={styles.laterTitle}>
            {t('home.share.title')}
          </h2>
          <p className={styles.laterTag}>{t('home.share.tag')}</p>
        </div>
        <p className={styles.laterBody}>
          {ttl ? t('home.share.body', { ttl }) : t('home.share.bodyNoTtl')}
        </p>
        <ButtonLink href="/share" variant="dark" size="lg" className={styles.laterButton}>
          {t('home.share.cta')}
        </ButtonLink>
      </section>

      <section className={styles.privacy} aria-labelledby="privacy-title">
        <h2 id="privacy-title" className={styles.privacyTitle}>
          {t('home.privacy.title')}
        </h2>
        <ul className={styles.points}>
          <li>
            <ConnectionIcon size={22} />
            <h3>{t('home.privacy.directTitle')}</h3>
            <p>{t('home.privacy.directBody')}</p>
          </li>
          <li>
            <LockIcon size={22} />
            <h3>{t('home.privacy.encryptedTitle')}</h3>
            <p>{t('home.privacy.encryptedBody')}</p>
          </li>
          <li>
            <ShieldIcon size={22} />
            <h3>{t('home.privacy.accountsTitle')}</h3>
            <p>{t('home.privacy.accountsBody')}</p>
          </li>
        </ul>
      </section>
    </div>
  );
}

export default HomeScreen;
