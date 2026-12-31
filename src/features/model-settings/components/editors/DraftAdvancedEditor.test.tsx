import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, useI18n, type Locale } from '@/shared/i18n/i18n';
import { describeServerOption } from '@/shared/config/server-options/serverOptions';
import { testConfig } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import DraftAdvancedEditor from './DraftAdvancedEditor';
import { controlChoiceCopy } from '@/shared/i18n/copy/controlChoiceCopy';
import { advancedSettingsHelp } from '../../copy/advancedSettingsHelp';
import { serverOptionDescription } from '@/shared/i18n/catalogs/serverOptionDescriptions';
import type { AppConfig } from '@/shared/api/types';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';

const options = [
  describeServerOption('--repeat-penalty N', 'Penalize repeated tokens.')!,
  describeServerOption('--mlock', 'Keep model weights in RAM.')!,
  describeServerOption('--custom-mode VALUE', 'Use the named processing mode.')!,
  describeServerOption('--custom-pair START END')!,
  // Verbatim shape from llama-server --help: the values live in the body.
  describeServerOption('-lm, --load-mode MODE', 'model loading mode (default: auto)\n- auto: mmap, unless a device does not support it\n- none: no special loading mode\n- mmap: memory-map model\n- mlock: keep the model in RAM\n- mmap+mlock: both of the above\n- dio: use DirectIO if available')!,
];

function mount(locale: Locale = 'en', benchmark = false, server_args: string[] = []) {
  const onChange = vi.fn();
  const onInvalid = vi.fn();
  function LocaleControl() {
    const { setLocale } = useI18n();
    return <button onClick={() => setLocale('ko')}>Switch language</button>;
  }
  render(<I18nProvider initialLocale={locale}><LocaleControl /><DraftAdvancedEditor cfg={{ ...testConfig, server_args, chat_options: {} }} options={options} disabled={false} benchmark={benchmark} onChange={onChange} onInvalid={onInvalid} /></I18nProvider>);
  return { onChange, onInvalid };
}

/** A runtime reports around 255 options; this stands in for that scale. */
const manyOptions = Array.from({ length: 120 }, (_, index) =>
  describeServerOption(`--generated-${index} N`, `Generated option ${index}.`)!);

describe('exclusive option editing', () => {
  it('starts with guided controls and preserves unknown repeated arguments when switching modes', () => {
    function Harness() {
      const [cfg, setCfg] = useState<AppConfig>({ ...testConfig, server_args: ['--custom-mode', '한글 경로', '--future-flag', 'one', '--future-flag', 'two'], chat_options: { min_p: 0.2 } });
      return <DraftAdvancedEditor cfg={cfg} options={options} disabled={false} benchmark={false}
        onChange={patch => setCfg(current => ({ ...current, ...patch }))} onInvalid={vi.fn()} />;
    }
    render(<I18nProvider initialLocale="en"><Harness /></I18nProvider>);
    expect(screen.queryByLabelText('Extra request JSON')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    const args = screen.getByLabelText('Extra server arguments (one per line)');
    const original = (args as HTMLTextAreaElement).value;
    expect(original).toContain('한글 경로');
    fireEvent.change(screen.getByLabelText('Extra request JSON'), { target: { value: '{' } });
    expect(screen.getByRole('button', { name: controlChoiceCopy.en.guided })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(controlChoiceCopy.en.fixBeforeSwitch);
    fireEvent.change(args, { target: { value: original } });
    expect(screen.getByRole('button', { name: controlChoiceCopy.en.guided })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Extra request JSON'), { target: { value: '{"min_p":0.4}' } });
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.guided }));
    expect(screen.queryByLabelText('Extra request JSON')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    expect(screen.getByLabelText('Extra server arguments (one per line)')).toHaveValue(original);
    expect(JSON.parse((screen.getByLabelText<HTMLTextAreaElement>('Extra request JSON')).value)).toEqual({ min_p: 0.4 });
  });

  function SynchronizedEditor() {
    const [cfg, setCfg] = useState<AppConfig>({ ...testConfig,
      server_args: ['--custom-mode', 'original', '--custom-pair', 'one', 'two'],
      chat_options: { min_p: 0.05, top_p: 0.9 } });
    const [invalid, setInvalid] = useState(new Set(['temperature']));
    return <>
      <button onClick={() => setCfg(current => ({ ...current, chat_options: { ...current.chat_options, min_p: 0.2 } }))}>Update request elsewhere</button>
      <button onClick={() => setCfg(current => ({ ...current, server_args: ['--custom-mode', 'newer', '--custom-pair', 'one', 'two', '--mlock'] }))}>Update arguments elsewhere</button>
      <button onClick={() => setCfg(current => ({ ...current, temperature: 0.7, server_args: [...current.server_args], chat_options: { ...current.chat_options } }))}>Update unrelated setting</button>
      <button onClick={() => setInvalid(current => { const next = new Set(current); next.delete('temperature'); return next; })}>Repair other setting</button>
      <button disabled={invalid.size > 0}>Apply settings</button>
      <DraftAdvancedEditor cfg={cfg} options={options} disabled={false} benchmark={false}
        onChange={patch => setCfg(current => ({ ...current, ...patch }))}
        onInvalid={(key, value) => setInvalid(current => { const next = new Set(current); if (value) next.add(key); else next.delete(key); return next; })} />
    </>;
  }

  it('refreshes edited request JSON from external changes and preserves the newer values on the next edit', () => {
    render(<I18nProvider initialLocale="en"><SynchronizedEditor /></I18nProvider>);
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    const chat = screen.getByLabelText<HTMLTextAreaElement>('Extra request JSON');
    const formatted = '{ "min_p": 0.1, "top_p": 0.9 }';
    fireEvent.change(chat, { target: { value: formatted } });
    chat.focus();
    chat.setSelectionRange(4, 4);
    fireEvent.click(screen.getByRole('button', { name: 'Update unrelated setting' }));
    expect(chat).toHaveValue(formatted);
    expect(chat).toHaveFocus();
    expect(chat.selectionStart).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: 'Update request elsewhere' }));
    expect(JSON.parse(chat.value)).toEqual({ min_p: 0.2, top_p: 0.9 });
    fireEvent.change(chat, { target: { value: chat.value.replace(/\}$/, ', "top_k": 40 }') } });
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.guided }));
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    expect(JSON.parse((screen.getByLabelText<HTMLTextAreaElement>('Extra request JSON')).value))
      .toEqual({ min_p: 0.2, top_p: 0.9, top_k: 40 });
  });

  it('refreshes edited raw arguments without resetting their formatting for unrelated updates', () => {
    render(<I18nProvider initialLocale="en"><SynchronizedEditor /></I18nProvider>);
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    const args = screen.getByLabelText<HTMLTextAreaElement>('Extra server arguments (one per line)');
    const formatted = '--custom-mode edited\n\n--custom-pair one two';
    fireEvent.change(args, { target: { value: formatted } });
    fireEvent.click(screen.getByRole('button', { name: 'Update unrelated setting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update request elsewhere' }));
    expect(args).toHaveValue(formatted);
    fireEvent.click(screen.getByRole('button', { name: 'Update arguments elsewhere' }));
    expect(args).toHaveValue('--custom-mode newer\n--custom-pair one two\n--mlock');
    fireEvent.change(args, { target: { value: `${args.value}\n--future-flag extra` } });
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.guided }));
    expect(screen.getByRole('textbox', { name: '--custom-mode' })).toHaveValue('newer');
    expect(screen.getByRole('switch', { name: '--mlock Enabled' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    expect(screen.getByLabelText('Extra server arguments (one per line)'))
      .toHaveValue('--custom-mode newer\n--custom-pair one two\n--mlock\n--future-flag extra');
  });

  it('refreshes only the externally changed guided option and preserves another incomplete draft', () => {
    render(<I18nProvider initialLocale="en"><SynchronizedEditor /></I18nProvider>);
    const mode = screen.getByRole('textbox', { name: '--custom-mode' });
    const pair = screen.getByRole('textbox', { name: '--custom-pair' });
    fireEvent.change(mode, { target: { value: 'edited' } });
    fireEvent.change(pair, { target: { value: 'one' } });
    pair.focus();
    (pair as HTMLInputElement).setSelectionRange(1, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Update unrelated setting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update arguments elsewhere' }));
    expect(mode).toHaveValue('newer');
    expect(pair).toHaveValue('one');
    expect(pair).toHaveFocus();
    expect((pair as HTMLInputElement).selectionStart).toBe(1);
    expect(screen.getByRole('button', { name: controlChoiceCopy.en.direct })).toBeDisabled();
    fireEvent.change(mode, { target: { value: `${(mode as HTMLInputElement).value}-edited` } });
    fireEvent.change(pair, { target: { value: 'one two' } });
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    expect(screen.getByLabelText('Extra server arguments (one per line)'))
      .toHaveValue('--custom-mode newer-edited\n--custom-pair one two\n--mlock');
  });

  it('clears only invalid drafts replaced externally and leaves other editors blocking apply', () => {
    render(<I18nProvider initialLocale="en"><SynchronizedEditor /></I18nProvider>);
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    fireEvent.change(screen.getByLabelText('Extra server arguments (one per line)'), { target: { value: '--custom-pair one' } });
    fireEvent.change(screen.getByLabelText('Extra request JSON'), { target: { value: '{' } });
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Update request elsewhere' }));
    expect(screen.getByLabelText('Extra server arguments (one per line)')).toHaveValue('--custom-pair one');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByLabelText('Extra request JSON')).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByLabelText('Extra server arguments (one per line)')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: controlChoiceCopy.en.guided })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Update arguments elsewhere' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Extra server arguments (one per line)')).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByRole('button', { name: controlChoiceCopy.en.guided })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Apply settings' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Repair other setting' }));
    expect(screen.getByRole('button', { name: 'Apply settings' })).toBeEnabled();
  });
});

describe('advanced options list size', () => {
  it('puts a bounded number of rows on screen and says how many matched', () => {
    // Every option rendered at once built a subtree of several thousand nodes
    // that stayed mounted, and the browser re-ran layout over all of it on each
    // keystroke and focus change. The search field is how the rest are reached.
    render(<I18nProvider initialLocale="en"><DraftAdvancedEditor cfg={{ ...testConfig, server_args: [], chat_options: {} }}
      options={manyOptions} disabled={false} benchmark={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    const rows = document.querySelectorAll('.model-settings-option');
    expect(rows.length).toBeLessThan(manyOptions.length);
    expect(screen.getByText(/Showing \d+ of 120 matching options/)).toBeVisible();
  });

  it('shows every match once the search narrows them below the bound', async () => {
    render(<I18nProvider initialLocale="en"><DraftAdvancedEditor cfg={{ ...testConfig, server_args: [], chat_options: {} }}
      options={manyOptions} disabled={false} benchmark={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    fireEvent.change(screen.getByLabelText('Search runtime options'), { target: { value: 'generated-11' } });
    await waitFor(() => expect(screen.queryByText(/Showing \d+ of/)).not.toBeInTheDocument());
    expect(document.querySelectorAll('.model-settings-option').length).toBeGreaterThan(0);
  });
});

describe('advanced settings explanations', () => {
  it.each<Locale>(['en', 'ko', 'ja', 'zh'])('associates raw editors with format and precedence help in %s', locale => {
    mount(locale);
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy[locale].direct }));
    const [args, chat] = screen.getAllByRole('textbox');
    expect(args).toHaveAccessibleDescription(advancedSettingsHelp[locale].args);
    expect(chat).toHaveAccessibleDescription(advancedSettingsHelp[locale].chat);
    expect(screen.getByText(advancedSettingsHelp[locale].args)).toBeVisible();
    expect(screen.getByText(advancedSettingsHelp[locale].chat)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy[locale].guided }));
    expect(screen.getByRole('searchbox')).toHaveAccessibleDescription(advancedSettingsHelp[locale].search);
  });

  it('shows option descriptions before expanding controls and explains omitted defaults', () => {
    mount();
    const description = screen.getByText('Keep model weights in RAM.');
    const card = description.closest('.model-settings-option')!;
    expect(description).toBeVisible();
    expect(card.querySelector('details')).not.toHaveAttribute('open');
    fireEvent.click(card.querySelector('summary')!);
    const toggle = screen.getByRole('switch', { name: '--mlock Enabled' });
    // Concrete documented defaults replace bare labels; the toggle help stays.
    expect(toggle).toHaveAccessibleDescription(expect.stringContaining(`Keep model weights in RAM. ${advancedSettingsHelp.en.toggle}`) as string);
    expect(toggle).toHaveAccessibleDescription(expect.stringContaining('using runtime default') as string);
    expect(card.textContent).toMatch(/using runtime default/);
    fireEvent.click(toggle);
  });

  it('finds options by localized help and associates that help with the editable control', () => {
    mount('ko');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '반복' } });
    const option = screen.getByText('--repeat-penalty', { selector: 'summary code' });
    const summary = option.closest('summary')!;
    expect(screen.queryByText('--mlock')).not.toBeInTheDocument();
    fireEvent.click(summary);
    expect(screen.getByRole('textbox', { name: '--repeat-penalty' })).toHaveAccessibleDescription(expect.stringContaining('반복') as string);
  });

  it('keeps custom runtime options explained when help text is absent', () => {
    mount();
    const missing = serverOptionDescription(defined(options[3]), 'en');
    const description = screen.getByText(missing);
    expect(description).toBeVisible();
    fireEvent.click(description.closest('.model-settings-option')!.querySelector('summary')!);
    // Genuine unknowns stay explicit instead of a bare default.
    expect(screen.getByRole('textbox', { name: '--custom-pair' })).toHaveAccessibleDescription(expect.stringContaining(`${missing} ${advancedSettingsHelp.en.multiple}`) as string);
    expect(screen.getByRole('textbox', { name: '--custom-pair' })).toHaveAccessibleDescription(expect.stringContaining('using runtime default (Not specified in runtime help)') as string);
  });

  it.each<Locale>(['ko', 'ja', 'zh'])('routes localized known and unregistered help to their controls in %s', locale => {
    mount(locale);
    fireEvent.click(screen.getByText('--mlock', { selector: 'summary code' }).closest('summary')!);
    expect(screen.getByRole('switch', { name: /^--mlock\b/ })).toHaveAccessibleDescription(expect.stringContaining(serverOptionDescription(defined(options[1]), locale)) as string);
    fireEvent.click(screen.getByText('--custom-mode', { selector: 'summary code' }).closest('summary')!);
    expect(screen.getByRole('textbox', { name: '--custom-mode' })).toHaveAccessibleDescription(expect.stringContaining(serverOptionDescription(defined(options[2]), locale)) as string);
  });

  it('updates explanation language immediately without resetting edited values', () => {
    mount();
    const description = screen.getByText('Keep model weights in RAM.');
    fireEvent.click(description.closest('.model-settings-option')!.querySelector('summary')!);
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    fireEvent.change(screen.getByLabelText('Extra request JSON'), { target: { value: '{"min_p":0.15}' } });
    fireEvent.click(screen.getByRole('button', { name: 'Switch language' }));
    expect(screen.queryByText('Keep model weights in RAM.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('추가 요청 JSON')).toHaveValue('{"min_p":0.15}');
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.ko.guided }));
    expect(screen.getByText(serverOptionDescription(defined(options[1]), 'ko'))).toBeVisible();
  });

  it('prompts for the value alone and suggests the modes --load-mode documents in prose', () => {
    const { onChange } = mount('ko');
    const card = screen.getByText('--load-mode', { selector: 'summary code' }).closest('.model-settings-option')!;
    fireEvent.click(card.querySelector('summary')!);
    const input = screen.getByRole('combobox', { name: '--load-mode' });
    // The flag belongs to the app, so the box asks for MODE and never for "--load-mode none".
    // Empty means the documented default, so the placeholder names it instead of a bare label.
    expect(input.getAttribute('placeholder')).toMatch(/^MODE · /);
    expect(input.getAttribute('placeholder')).toContain('auto');
    expect(card.querySelector('select, datalist')).not.toBeInTheDocument();
    fireEvent.click(input);
    expect(screen.getAllByRole('option').map(item => item.textContent))
      .toEqual(['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio']);
    expect(input).toHaveAccessibleDescription(expect.stringContaining(advancedSettingsHelp.ko.single) as string);
    fireEvent.click(screen.getByRole('option', { name: 'none' }));
    expect(onChange).toHaveBeenLastCalledWith({ server_args: ['--load-mode', 'none'] });
    expect(input).toHaveValue('none');
    expect(card.querySelector('.model-settings-option-default')).not.toHaveTextContent('사용 중');
  });

  it('accepts typed values beyond the suggested modes and clears back to the default', () => {
    const { onChange, onInvalid } = mount();
    const card = screen.getByText('--load-mode', { selector: 'summary code' }).closest('.model-settings-option')!;
    fireEvent.click(card.querySelector('summary')!);
    const input = screen.getByRole('combobox', { name: '--load-mode' });
    fireEvent.change(input, { target: { value: 'future-mode' } });
    expect(input).toHaveValue('future-mode');
    expect(onChange).toHaveBeenLastCalledWith({ server_args: ['--load-mode', 'future-mode'] });
    expect(onInvalid).toHaveBeenLastCalledWith('--load-mode', false);
    fireEvent.change(input, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ server_args: [] });
  });

  it('disables suggestion comboboxes with the rest of the editor', () => {
    render(<I18nProvider initialLocale="en"><DraftAdvancedEditor cfg={{ ...testConfig, server_args: [], chat_options: {} }} options={options} disabled benchmark={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    const card = screen.getByText('--load-mode', { selector: 'summary code' }).closest('.model-settings-option')!;
    fireEvent.click(card.querySelector('summary')!);
    const input = screen.getByRole('combobox', { name: '--load-mode' });
    expect(input).toBeDisabled();
    fireEvent.click(input);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('shows a saved flag and its value on one raw line and splits an edited line back into argv', () => {
    const { onChange, onInvalid } = mount('en', false, ['--jinja', '--load-mode', 'none']);
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    const args = defined(screen.getAllByRole('textbox')[0]);
    expect(args).toHaveValue('--jinja\n--load-mode none');
    // Everything after the flag is one value, so a path keeps its spaces.
    fireEvent.change(args, { target: { value: String.raw`--load-mode mmap` + '\n--custom-mode C:\\My Models\\x' } });
    expect(onChange).toHaveBeenLastCalledWith({ server_args: ['--load-mode', 'mmap', '--custom-mode', String.raw`C:\My Models\x`] });
    fireEvent.change(args, { target: { value: '--load-mode' } });
    expect(onInvalid).toHaveBeenLastCalledWith('server_args', true);
  });

  it('preserves benchmark request JSON while allowing an explicit clear of old overrides', () => {
    const onChange = vi.fn();
    const cfg = { ...testConfig, server_args: [], chat_options: { max_tokens: -2 } };
    const view = (disabled: boolean) => <I18nProvider initialLocale="en"><DraftAdvancedEditor cfg={cfg} options={options}
      disabled={disabled} benchmark onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>;
    const rendered = render(view(false));
    fireEvent.click(screen.getByRole('button', { name: controlChoiceCopy.en.direct }));
    expect(screen.getByLabelText(modelSettingsCopy.en.rawArgs)).toBeEnabled();
    expect(screen.getByLabelText(modelSettingsCopy.en.rawChat)).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: modelSettingsCopy.en.reset }));
    expect(onChange).toHaveBeenLastCalledWith({ chat_options: {} });
    rendered.rerender(view(true));
    expect(screen.getByRole('button', { name: modelSettingsCopy.en.reset })).toBeDisabled();
  });
});
