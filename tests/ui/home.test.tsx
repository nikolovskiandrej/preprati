// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AppShell } from '../../src/client/app/AppShell';
import { shouldPlayIntro } from '../../src/client/brand/IntroSplash';
import { clearHandedOffFiles, handedOffFiles } from '../../src/client/lib/handoff';
import { HomeScreen } from '../../src/client/screens/HomeScreen';
import { renderWithProviders } from './render';

describe('Home', () => {
  it('shows the brand, the headline and both transfer modes', () => {
    renderWithProviders(
      <AppShell introActive={false}>
        <HomeScreen />
      </AppShell>,
    );
    // The logo links home and is named with the exact wordmark.
    expect(screen.getByRole('link', { name: 'preprati. — Home' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('From here to there.');
    expect(
      screen.getByText(/No accounts\. No installations\. Just transfer\./),
    ).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'Quick Transfer' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Share Files' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Send files' })).toHaveAttribute('href', '/send');
    expect(screen.getByRole('link', { name: 'Receive files' })).toHaveAttribute('href', '/receive');
    expect(screen.getByRole('link', { name: 'Create a share link' })).toHaveAttribute(
      'href',
      '/share',
    );
    expect(screen.getByText(/kept for 24 hours/)).toBeInTheDocument();
    expect(screen.getByText('Made by')).toBeInTheDocument();
  });

  it('validates pairing codes and navigates to the join page', async () => {
    const user = userEvent.setup();
    const { location } = renderWithProviders(<HomeScreen />);
    const input = screen.getByLabelText('Have a pairing code?');
    await user.type(input, 'nope');
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(screen.getByText(/Codes have 6 letters or digits/)).toHaveAttribute('role', 'alert');
    expect(input).toHaveAttribute('aria-invalid', 'true');

    await user.clear(input);
    await user.type(input, 'k7m-4qx');
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(location.history?.at(-1)).toBe('/j/K7M4QX');
  });

  it('takes files dropped on the page to Send', () => {
    const { location } = renderWithProviders(<HomeScreen />);
    const file = new File(['x'], 'photo.jpg', { type: 'image/jpeg' });
    fireEvent.drop(screen.getByRole('region', { name: 'Quick Transfer' }), {
      dataTransfer: { types: ['Files'], files: [file] },
    });
    expect(location.history?.at(-1)).toBe('/send');
    expect(handedOffFiles()).toEqual([file]);
    clearHandedOffFiles();
  });

  it('switches the whole interface to Macedonian from Settings, keeping the Latin wordmark', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <AppShell introActive={false}>
        <HomeScreen />
      </AppShell>,
    );
    // Nothing on the page itself switches language or appearance.
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('radio', { name: 'Македонски' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Од тука до таму.');
    expect(screen.getByRole('link', { name: 'Испрати датотеки' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'preprati. — Почетна' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('mk');
    const languages = screen.getByRole('group', { name: 'Јазик' });
    expect(within(languages).getByRole('radio', { name: 'Македонски' })).toBeChecked();
    expect(localStorage.getItem('preprati.locale')).toBe('mk');
  });

  it('keeps an appearance chosen in Settings, and follows the system again', async () => {
    const user = userEvent.setup();
    localStorage.clear();
    renderWithProviders(
      <AppShell introActive={false}>
        <HomeScreen />
      </AppShell>,
    );
    const open = screen.getByRole('button', { name: /Settings|Поставки/ });
    await user.click(open);
    const [system, , dark] = within(
      screen.getByRole('group', { name: /Appearance|Изглед/ }),
    ).getAllByRole('radio');
    expect(system).toBeChecked();
    await user.click(dark!);
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    expect(localStorage.getItem('preprati.theme')).toBe('dark');
    await user.click(system!);
    expect(localStorage.getItem('preprati.theme')).toBeNull();
    await user.keyboard('{Escape}');
    expect(open).toHaveFocus();
  });
});

describe('startup intro', () => {
  it('plays only on the home page and not for deep links', () => {
    expect(shouldPlayIntro({ pathname: '/s/abc', search: '' })).toBe(false);
    expect(shouldPlayIntro({ pathname: '/j/abc', search: '' })).toBe(false);
    expect(shouldPlayIntro({ pathname: '/', search: '?intro' })).toBe(true);
  });
});
