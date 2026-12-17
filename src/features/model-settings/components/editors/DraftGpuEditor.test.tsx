import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/shared/i18n/i18n';
import type { DeviceReport, GpuPlacement } from '@/shared/api/types';
import DraftGpuEditor from './DraftGpuEditor';
import { emptyGpuPlacement, runtimeGpuDevices } from '@/shared/runtime/sessionUtils';
import { useState } from 'react';

const device = { profile: { gpus: [
  { stable_id: 'gpu-a', name: 'Radeon 9700', vendor: 'amd', integrated: false, vram_mb: 16384 },
  { stable_id: 'gpu-b', name: 'Radeon 9700', vendor: 'amd', integrated: false, vram_mb: 16384 },
] }, backends: [] } as unknown as DeviceReport;

const twoGpus: GpuPlacement = {
  gpu_ids: ['gpu-a', 'gpu-b'], main_gpu: null, split_mode: 'layer', tensor_split: [], draft_gpu_id: null,
};

function mount(placement: GpuPlacement = twoGpus, devices = device) {
  const onChange = vi.fn();
  const onInvalid = vi.fn();
  render(<I18nProvider initialLocale="en"><DraftGpuEditor placement={placement} device={devices} disabled={false} onChange={onChange} onInvalid={onInvalid} /></I18nProvider>);
  return { onChange, onInvalid };
}

describe('DraftGpuEditor device list', () => {
  it('names runtime-reported devices by their runtime index without an app GPU number or internal id', () => {
    const runtimeDevices = { profile: { gpus: runtimeGpuDevices('cuda', ['CUDA0: Example GPU (24563 MiB, 23012 MiB free)']) }, backends: [] } as unknown as DeviceReport;
    mount({ ...twoGpus, gpu_ids: [] }, runtimeDevices);
    const row = screen.getByRole('checkbox', { name: /^CUDA0 · Example GPU/ }).closest('label');
    expect(row).not.toHaveTextContent('GPU 0');
    expect(row).not.toHaveTextContent('runtime:cuda');
  });

  it('keeps the identity that tells two cards of the same model apart', () => {
    mount();
    expect(screen.getByRole('checkbox', { name: /^GPU 0 · Radeon 9700 gpu-a\b/ })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /^GPU 1 · Radeon 9700 gpu-b\b/ })).toBeInTheDocument();
  });
});

describe('DraftGpuEditor linkage', () => {
  it('shows the saved manual placement without changing either field and switches explicitly to GPU selection', () => {
    const onChange = vi.fn();
    const manualChanges = vi.fn();
    function Harness() {
      const [manual, setManual] = useState('CUDA0,CUDA1');
      return <DraftGpuEditor placement={{ ...twoGpus, draft_gpu_id: 'gpu-b' }} device={device} disabled={false} onChange={onChange}
        draftDevice={manual} onDraftDeviceChange={value => { manualChanges(value); setManual(value); }} onInvalid={vi.fn()} />;
    }
    render(<I18nProvider initialLocale="en"><Harness /></I18nProvider>);
    expect(screen.getByRole('textbox', { name: /^--spec-draft-device\b/ })).toHaveValue('CUDA0,CUDA1');
    expect(screen.queryByRole('combobox', { name: /^--spec-draft-device\b/ })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled(); expect(manualChanges).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /^--spec-draft-device\b/ }), { target: { value: 'none' } });
    expect(manualChanges).toHaveBeenLastCalledWith('none');
    fireEvent.click(screen.getByRole('combobox', { name: 'Draft model device' }));
    fireEvent.click(screen.getByRole('option', { name: 'Choose a detected GPU' }));
    expect(manualChanges).toHaveBeenLastCalledWith('');
    expect(screen.queryByRole('textbox', { name: /^--spec-draft-device\b/ })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /^--spec-draft-device\b/ })).toHaveTextContent('gpu-b');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('combobox', { name: 'Draft model device' }));
    fireEvent.click(screen.getByRole('option', { name: 'Enter device names' }));
    expect(screen.getByRole('textbox', { name: /^--spec-draft-device\b/ })).toHaveValue('');
    expect(screen.queryByRole('combobox', { name: /^--spec-draft-device\b/ })).not.toBeInTheDocument();
  });

  it('keeps weights editable in non-tensor modes while two GPUs are selected', () => {
    mount();
    expect(screen.getByRole('textbox', { name: /^--tensor-split\b/ })).toBeEnabled();
  });

  it('disables the weights input with fewer than two GPUs selected', () => {
    mount({ ...twoGpus, gpu_ids: ['gpu-a'] });
    expect(screen.getByRole('textbox', { name: /^--tensor-split\b/ })).toBeDisabled();
  });

  it('disables the main GPU selector with no GPU selected', () => {
    mount({ ...twoGpus, gpu_ids: [] });
    expect(screen.getByRole('combobox', { name: /^--main-gpu\b/ })).toBeDisabled();
  });

  it('keeps mode switches passing weights through untouched', () => {
    const { onChange } = mount({ ...twoGpus, split_mode: 'tensor', tensor_split: [1, 1] });
    fireEvent.click(screen.getByRole('combobox', { name: /^--split-mode\b/ }));
    fireEvent.click(screen.getByRole('option', { name: 'layer' }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ split_mode: 'layer', tensor_split: [1, 1] }));
  });

  it('stays quiet about missing devices before the runtime reports any', () => {
    // A backend switch empties this list until the new probe answers; warning
    // then claimed every saved GPU was gone.
    mount(twoGpus, { ...device, profile: { ...device.profile, gpus: [] } });
    expect(screen.queryByText('This saved assignment references a GPU that is not detected. Reselect it before loading.')).not.toBeInTheDocument();
  });

  it('names a main GPU and a split mode instead of offering an automatic choice', async () => {
    mount({ ...twoGpus, main_gpu: null, split_mode: 'none' });
    expect(screen.getByRole('combobox', { name: /^--main-gpu\b/ })).toHaveTextContent('gpu-a');
    expect(screen.getByRole('combobox', { name: /^--split-mode\b/ })).toHaveTextContent('layer');

    fireEvent.click(screen.getByRole('combobox', { name: /^--split-mode\b/ }));
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(4));
    expect(screen.queryByRole('option', { name: 'Automatic' })).not.toBeInTheDocument();
  });

  it('keeps the automatic choice for the draft device, which is genuinely optional', async () => {
    mount();
    fireEvent.click(screen.getByRole('combobox', { name: /^--spec-draft-device\b/ }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Automatic' })).toBeInTheDocument());
  });

  it('offers no action that empties the placement', () => {
    // An empty selection means "let the backend decide", which this app refuses
    // for indistinguishable cards. Selecting a runtime fills the placement with
    // the devices it reports, so there is nothing here to clear it back to.
    mount();
    expect(screen.queryByRole('button', { name: 'Automatic' })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('lets the user clear a saved assignment when the selected runtime reports no GPUs', () => {
    const placement = { ...twoGpus, main_gpu: 'gpu-a', tensor_split: [1, 2], draft_gpu_id: 'gpu-b' };
    const { onChange, onInvalid } = mount(placement, { ...device, profile: { ...device.profile, gpus: [] } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear GPU assignment' }));
    expect(onChange).toHaveBeenCalledWith(emptyGpuPlacement());
    expect(onInvalid).toHaveBeenCalledWith('gpu_tensor_split', false);
    expect(placement.gpu_ids).toEqual(['gpu-a', 'gpu-b']);
  });

  it('keeps the clear action disabled while runtime settings are locked', () => {
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><DraftGpuEditor placement={twoGpus} device={null} disabled onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    const clear = screen.getByRole('button', { name: 'Clear GPU assignment' });
    expect(clear).toBeDisabled();
    fireEvent.click(clear);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not offer recovery for an already empty CPU assignment', () => {
    const { onChange } = mount(emptyGpuPlacement(), { ...device, profile: { ...device.profile, gpus: [] } });
    expect(screen.queryByRole('button', { name: 'Clear GPU assignment' })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the draft GPU selector enabled with an inactive hint when stale draft_gpu_id exists under non-draft spec_type', () => {
    const onChange = vi.fn();
    render(
      <I18nProvider initialLocale="en">
        <DraftGpuEditor
          placement={{ ...twoGpus, draft_gpu_id: 'gpu-missing' }}
          device={device}
          disabled={false}
          draftModelRelevant={false}
          onChange={onChange}
          onInvalid={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.getByText('This saved assignment references a GPU that is not detected. Reselect it before loading.')).toBeVisible();
    expect(screen.getByRole('combobox', { name: /^--spec-draft-device\b/ })).toBeEnabled();
    expect(document.querySelector('[data-inactive-note="spec_draft_device"]')).toBeVisible();
  });

  it('disables empty tensor split in single mode while keeping saved weights editable to clear', () => {
    const { unmount } = render(
      <I18nProvider initialLocale="en">
        <DraftGpuEditor placement={{ ...twoGpus, split_mode: 'single', tensor_split: [] }} device={device} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByRole('textbox', { name: /^--tensor-split\b/ })).toBeDisabled();
    expect(document.querySelector('[data-inactive-note="tensor_split"]')).toBeVisible();
    unmount();

    render(
      <I18nProvider initialLocale="en">
        <DraftGpuEditor placement={{ ...twoGpus, split_mode: 'single', tensor_split: [1, 1] }} device={device} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByRole('textbox', { name: /^--tensor-split\b/ })).toBeEnabled();
    expect(document.querySelector('[data-inactive-note="tensor_split"]')).toBeVisible();
  });
});
