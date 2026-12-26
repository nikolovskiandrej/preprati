/**
 * Settings: appearance and language. Opened on purpose from the header, as a
 * dialog, so a transfer running underneath carries on. Changes apply at once.
 */
import { useTheme, type ThemePreference } from '../../app/theme';
import { LOCALES, useI18n, type Locale } from '../../i18n';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import styles from './SettingsDialog.module.css';

function Choice<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
}: {
  legend: string;
  name: string;
  value: T;
  options: Array<{ id: T; label: string; lang?: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className={styles.group}>
      <legend className={styles.legend}>{legend}</legend>
      <div className={styles.options}>
        {options.map((option) => (
          <label key={option.id} className={styles.option} lang={option.lang}>
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={value === option.id}
              onChange={() => onChange(option.id)}
              data-autofocus={value === option.id && name === 'appearance' ? true : undefined}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, locale, setLocale } = useI18n();
  const { preference, setPreference } = useTheme();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('settings.title')}
      footer={
        <Button variant="dark" onClick={onClose}>
          {t('common.done')}
        </Button>
      }
    >
      <Choice<ThemePreference>
        legend={t('settings.appearance')}
        name="appearance"
        value={preference}
        options={[
          { id: 'system', label: t('settings.system') },
          { id: 'light', label: t('settings.light') },
          { id: 'dark', label: t('settings.dark') },
        ]}
        onChange={setPreference}
      />
      <Choice<Locale>
        legend={t('common.language')}
        name="language"
        value={locale}
        // Each language is named in itself.
        options={LOCALES.map((option) => ({ id: option.id, label: option.name, lang: option.id }))}
        onChange={setLocale}
      />
    </Dialog>
  );
}
