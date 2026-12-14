import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import ModelBadges, { fittingModelBadgeCount, modelBadges, summaryModelBadges } from './ModelBadges';
import { I18nProvider } from '../../i18n/i18n';

describe('model metadata badges', () => {
  it('reads name hints from immutable repository snapshots while preserving declared metadata', () => {
    const path = '/synthetic/cache/models--community--Qwen3-8B/snapshots/' + 'a'.repeat(40);
    expect(modelBadges(path).map(badge => badge.value)).toEqual(['Qwen3', '8B']);
    expect(modelBadges(path, { architecture: 'declared-architecture' })[0]).toEqual({ kind: 'architecture', value: 'declared-architecture', source: 'metadata' });
  });
  it('displays declared architectures and arbitrary tags without a family allowlist or four-tag limit', () => {
    const badges = modelBadges('Qwen3.8-Flash-Next-8B-Q8_0.gguf', {
      architecture: 'qwen4exp', size_label: '30B-A3B', quantization: 'Q4_K_M',
      expert_count: 128, expert_used_count: 8, finetune: 'Instruct', license: 'apache-2.0',
      languages: ['en', 'ko'], tags: ['reasoning', 'custom-tag'],
    }, ['gguf', 'text-generation', 'en', 'reasoning', 'qwen4exp', 'sixth-tag']);
    const values = badges.map(badge => badge.value);
    expect(values).toEqual(expect.arrayContaining(['qwen4exp', '30B-A3B', 'Q4_K_M', 'MoE', 'experts:128',
      'active-experts:8', 'Instruct', 'license:apache-2.0', 'en', 'ko', 'reasoning', 'custom-tag', 'sixth-tag']));
    expect(values).not.toContain('Qwen3.8');
    expect(values).not.toContain('8B');
    expect(values).not.toContain('Q8_0');
    expect(values.filter(value => value === 'qwen4exp')).toHaveLength(1);
    expect(values.filter(value => value === 'reasoning')).toHaveLength(1);
  });
  it('extracts name hints without interpreting parent folders as model metadata', () => {
    expect(modelBadges('C:\\models\\Gemma-27B\\Qwen3-8B-Q4_K_M-00001-of-00003.gguf')).toEqual([
      { kind: 'family', value: 'Qwen3', source: 'filename' },
      { kind: 'parameters', value: '8B', source: 'filename' },
      { kind: 'quantization', value: 'Q4_K_M', source: 'filename' },
    ]);
    expect(modelBadges('/Qwen-32B-Q8_0/unknown.gguf')).toEqual([]);
    expect(modelBadges('')).toEqual([]);
  });
  it.each([
    ['community/gemma-3-4b-it-GGUF', ['gemma-3', '4B']],
    ['Mixtral-8x7B-IQ4_XS.gguf', ['Mixtral', '8X7B', 'IQ4_XS']],
    ['EmbeddingGemma-300M-BF16.gguf', ['EmbeddingGemma', '300M', 'BF16']],
    ['mmproj-F16.gguf', ['F16', 'mmproj']],
    ['model-1.5B-MXFP4_MOE.gguf', ['1.5B', 'MXFP4_MOE']],
    ['model-Q4_K_M_custom.gguf', ['Q4_K_M']],
    ['model-TQ2_0.gguf', ['TQ2_0']],
  ])('recognizes %s', (name, values) => {
    expect(modelBadges(name).map(badge => badge.value)).toEqual(values);
  });
  it('uses the declared architecture instead of treating a filename family as architecture', () => {
    expect(modelBadges('Qwen3-8B.gguf', { architecture: 'llama', context_length: 32768 })).toEqual([
      { kind: 'architecture', value: 'llama', source: 'metadata' },
      { kind: 'parameters', value: '8B', source: 'filename' },
      { kind: 'context', value: '32K', source: 'metadata' },
    ]);
  });
  it('localizes badge descriptions and identifies the source', () => {
    render(<I18nProvider initialLocale="ko"><ModelBadges model="Qwen3-8B-Q4_K_M.gguf" metadata={{ architecture: 'qwen3' }} /></I18nProvider>);
    expect(screen.getByTitle('아키텍처: qwen3 · 모델 파일 정보')).toBeVisible();
    expect(screen.getByTitle('양자화: Q4_K_M · 모델명에서 읽은 정보')).toBeVisible();
  });
  it('prioritizes capabilities and omits administrative and duplicate tags only from the summary', () => {
    const all = modelBadges('community/Qwen3-30B-GGUF', undefined,
      ['base_model:original/Qwen3-30B', 'transformers', 'community', 'qwen', 'gguf', 'region:us', 'text-generation', 'MoE', 'custom-tag']);
    expect(summaryModelBadges(all, [{ role: 'publisher', name: 'community' }]).map(badge => badge.value))
      .toEqual(['Qwen3', '30B', 'gguf', 'text-generation', 'MoE']);
    expect(all.map(badge => badge.value)).toContain('base_model:original/Qwen3-30B');
    expect(all.map(badge => badge.value)).toContain('custom-tag');
  });
  it('keeps unfamiliar metadata architectures and short tags eligible for a summary', () => {
    expect(summaryModelBadges(modelBadges('unknown.gguf', { architecture: 'future-architecture', tags: ['future-task'] }))
      .map(badge => badge.value)).toEqual(['future-architecture', 'future-task']);
  });
  it('explains an unidentified artifact format while retaining literal tags from the model author', () => {
    render(<I18nProvider initialLocale="ko"><ModelBadges mode="detail" model="synthetic-deployment.json" tags={['unknown']}
      artifact={{ path: 'synthetic-deployment.json', name: 'Synthetic model', format: 'unknown', role: 'model', size_bytes: 1, file_count: 1,
        architectures: [], modalities: { text: true, image: false, audio: false, video: false }, missing: [], incomplete: false, ownership: 'external', notes: [] }} /></I18nProvider>);
    expect(screen.getByTitle('모델 형식: 형식 미확인 · 모델 파일 정보')).toBeVisible();
    expect(screen.getByTitle('태그: unknown · Hugging Face 모델 정보')).toBeVisible();
    expect(screen.queryByTitle('태그: unknown · 모델 파일 정보')).toBeNull();
  });
  it('reserves the omitted count within two rows as the column narrows and grows', () => {
    const widths = [70, 70, 70, 70, 70];
    expect(fittingModelBadgeCount(500, widths, 50, 9)).toBe(5);
    expect(fittingModelBadgeCount(160, widths, 50, 9)).toBe(3);
    expect(fittingModelBadgeCount(90, widths, 50, 9)).toBe(1);
    expect(fittingModelBadgeCount(30, widths, 50, 9)).toBe(1);
    expect(fittingModelBadgeCount(90, [70, 70], 50, 2)).toBe(2);
  });
  it('keeps a single-row summary to what fits beside the omitted count', () => {
    const widths = [70, 70, 70, 70, 70];
    expect(fittingModelBadgeCount(500, widths, 50, 9, 4, 1)).toBe(5);
    expect(fittingModelBadgeCount(250, widths, 50, 9, 4, 1)).toBe(2);
    expect(fittingModelBadgeCount(90, widths, 50, 9, 4, 1)).toBe(0);
  });
  it('exposes the complete long values and attribution in a collapsible detail view', () => {
    const { container } = render(<I18nProvider initialLocale="ko"><ModelBadges mode="detail" model="Qwen3-8B-Q4_K_M.gguf"
      repository="community/model" metadata={{ author: 'Original Team', architecture: 'qwen3', context_length: 32768 }}
      tags={['gguf', 'text-generation', 'base_model:original/very-long-model-name', 'license:apache-2.0']} /></I18nProvider>);
    const disclosure = container.querySelector('details')!;
    expect(disclosure).not.toHaveAttribute('open');
    fireEvent.click(within(disclosure).getByText(/전체 모델 정보/));
    expect(disclosure).toHaveAttribute('open');
    expect(within(disclosure).getByText('original/very-long-model-name')).toBeVisible();
    expect(within(disclosure).getByText('Original Team')).toBeVisible();
    expect(within(disclosure).getByText('apache-2.0')).toBeVisible();
    expect(container.querySelector('.model-badges:not(.model-badges--measure)')!.children).toHaveLength(6);
  });
  it('keeps the compact summary free of nested interactive controls', () => {
    const { container } = render(<I18nProvider initialLocale="en"><button type="button"><ModelBadges mode="compact" model="unknown.gguf"
      tags={['region:us', 'base_model:original/model']} /></button></I18nProvider>);
    expect(screen.getByText('+2 more')).toBeVisible();
    expect(container.querySelector('.model-information')!.querySelector('button, summary, a')).toBeNull();
  });

  it('renders the publisher badge for non-GGUF artifacts using artifact.repository', () => {
    render(<I18nProvider initialLocale="en">
      <ModelBadges
        mode="compact"
        model="hf-owner/qwen3-mlx"
        artifact={{
          path: 'models/hf/hf-owner--qwen3-mlx/snapshots/0123456789abcdef0123456789abcdef01234567',
          name: 'qwen3-mlx',
          format: 'mlx',
          role: 'model',
          size_bytes: 1024,
          file_count: 1,
          repository: 'hf-owner/qwen3-mlx',
          architectures: [],
          modalities: { text: true, image: false, audio: false, video: false },
          incomplete: false,
          missing: [],
          ownership: 'hf-cache',
          notes: [],
        }}
      />
    </I18nProvider>);
    expect(screen.getByText('hf-owner')).toBeVisible();
  });

  it('omits .model-information when an artifact has neither badges nor publisher attribution', () => {
    const { container } = render(<I18nProvider initialLocale="en">
      <ModelBadges model="models/custom.gguf" />
    </I18nProvider>);
    expect(container.querySelector('.model-information')).toBeNull();
  });
});
