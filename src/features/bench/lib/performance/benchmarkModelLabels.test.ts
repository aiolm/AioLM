import { describe, expect, it } from 'vitest';
import { ggufModelName } from './benchmarkModelLabels';

describe('GGUF model name', () => {
  it('drops the architecture and size the name already spells out and keeps the quantization', () => {
    expect(ggufModelName({ name: 'Qwen3 8B', architecture: 'qwen3', size_label: '8B', quantization: 'Q4_K_M' }))
      .toEqual({ name: 'Qwen3 8B', qualifiers: ['Q4_K_M'] });
  });

  it('matches whole words only, so a size inside a larger number stays', () => {
    expect(ggufModelName({ name: 'Example 18B', architecture: null, size_label: '8B', quantization: null }))
      .toEqual({ name: 'Example 18B', qualifiers: ['8B'] });
  });

  it('lets the remaining fields stand in for a missing name', () => {
    expect(ggufModelName({ name: null, architecture: 'llama', size_label: '7B', quantization: 'Q8_0' }))
      .toEqual({ name: 'llama', qualifiers: ['7B', 'Q8_0'] });
    expect(ggufModelName({ name: ' ', architecture: null, size_label: null, quantization: null })).toBeNull();
  });
});
