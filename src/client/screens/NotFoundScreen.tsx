import { MARK_PLANE, MARK_PLANE_ROUNDING } from '../brand/geometry';
import { useI18n } from '../i18n';
import { ArrowLeftIcon } from '../icons';
import { ButtonLink } from '../ui/Button';
import styles from './NotFoundScreen.module.css';

export default function NotFoundScreen() {
  const { t } = useI18n();
  return (
    <div className={styles.page}>
      <svg className={styles.lost} viewBox="0 0 320 120" aria-hidden="true" focusable="false">
        <path
          d="M8 96 C60 96 74 30 126 30 C160 30 162 70 138 72 C118 73 116 44 150 40 C176 37 192 52 204 60"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray="2 11"
        />
        {/* The brand plane, nose down. */}
        <path
          d={MARK_PLANE}
          fill="var(--tangerine)"
          stroke="var(--tangerine)"
          strokeWidth={MARK_PLANE_ROUNDING}
          strokeLinejoin="round"
          transform="translate(262 78) rotate(72) scale(0.55) translate(-182 -108)"
        />
      </svg>
      <h1 className={styles.title}>{t('notFound.title')}</h1>
      <p className={styles.body}>{t('notFound.body')}</p>
      <ButtonLink href="/" variant="dark" icon={ArrowLeftIcon}>
        {t('common.goHome')}
      </ButtonLink>
    </div>
  );
}
