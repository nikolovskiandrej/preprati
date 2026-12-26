import { useCallback, useState, type ReactNode } from 'react';
import { Link } from 'wouter';
import { Logo } from '../brand/Logo';
import { NoteaAttribution } from '../brand/NoteaAttribution';
import { SettingsDialog } from '../features/settings/SettingsDialog';
import { SettingsIcon } from '../icons';
import { useI18n } from '../i18n';
import { useConfig } from './config';
import { useTheme } from './theme';
import styles from './AppShell.module.css';

export function AppShell({ children, introActive }: { children: ReactNode; introActive: boolean }) {
  const { t } = useI18n();
  const { theme } = useTheme();
  const { config } = useConfig();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  return (
    <div className={styles.app}>
      <a href="#main" className={styles.skip}>
        {t('common.skipToContent')}
      </a>
      <header className={`container ${styles.header}`}>
        <Link
          href="/"
          className={styles.home}
          aria-label={`${t('common.brand')} — ${t('common.home')}`}
        >
          {introActive ? (
            <span className={styles.logoPlaceholder} aria-hidden="true">
              <Logo />
            </span>
          ) : (
            <Logo layoutId="brand-lockup" />
          )}
        </Link>
        <button
          type="button"
          className={styles.settings}
          aria-haspopup="dialog"
          onClick={() => setSettingsOpen(true)}
        >
          <SettingsIcon size={20} />
          <span>{t('settings.title')}</span>
        </button>
      </header>
      <main id="main" className={styles.main} tabIndex={-1}>
        {children}
      </main>
      <footer className={styles.footer}>
        <div className="container">
          <div className={styles.attribution}>
            <NoteaAttribution url={config?.attribution.url ?? null} theme={theme} />
          </div>
        </div>
      </footer>
      <SettingsDialog open={settingsOpen} onClose={closeSettings} />
    </div>
  );
}
