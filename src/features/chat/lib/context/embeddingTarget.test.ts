// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { SessionStatus } from '@/shared/api/types';
import { embeddingSessionLabel, embeddingSessionPath, selectEmbeddingSession } from './embeddingTarget';

const session = (id: string): SessionStatus => ({ id, name: id, state: 'running', url: 'http://127.0.0.1:9090', model: 'synthetic',
  engine: { provider: 'vllm', runtime_id: id, upstream_model: 'synthetic', modalities: { text: true, image: false, audio: false, video: false }, request_fields: {}, embedding_model: `${id}-encoder` } });

describe('document embedding target', () => {
  it('distinguishes sessions running the same named embedding model in the target picker', () => {
    const first = { ...session('candidate-a'), name: 'shared encoder' };
    const second = { ...session('candidate-b'), name: 'shared encoder', engine: first.engine };
    expect(embeddingSessionLabel(first)).not.toBe(embeddingSessionLabel(second));
    expect(embeddingSessionLabel(first)).toContain('candidate-a');
    expect(embeddingSessionLabel(second)).toContain('candidate-b');
  });
  it('shows the embedding model file path only when the label shortens a path', () => {
    const local = session('local');
    local.engine = { ...local.engine!, embedding_model: String.raw`\\?\C:\models\a\encoder.gguf` };
    expect(embeddingSessionPath(local)).toBe(String.raw`C:\models\a\encoder.gguf`);
    expect(embeddingSessionPath(session('hosted'))).toBeUndefined();
  });
  it('names a session embedding with its own model after the loaded file, not the id the engine reports', () => {
    const own = session('own');
    own.model = 'encoder';
    own.engine = { ...own.engine!, embedding_model: 'encoder' };
    own.execution = { active_model: String.raw`C:\models\a\encoder.gguf` };
    expect(embeddingSessionLabel(own)).toBe('own · encoder.gguf');
    expect(embeddingSessionPath(own)).toBe(String.raw`C:\models\a\encoder.gguf`);
    own.engine = { ...own.engine, embedding_model: 'org/other-encoder' };
    expect(embeddingSessionLabel(own)).toBe('own · org/other-encoder');
    expect(embeddingSessionPath(own)).toBeUndefined();
  });
  it.each([
    ['org/encoder-00001-of-00004.gguf', 'org/encoder.gguf'],
    ['encoder-00004-of-00004', 'encoder'],
    ['org/encoder', 'org/encoder'],
    ['org/encoder-00005-of-00004.gguf', 'org/encoder-00005-of-00004.gguf'],
    ['org/encoder-00001-of-00004.bin', 'org/encoder-00001-of-00004.bin'],
    ['org/encoder-0001-of-0004.gguf', 'org/encoder.gguf'],
    ['C:\\models\\encoder-00001-of-00004.gguf', 'encoder.gguf'],
    ['/models/encoder-0004-of-0004.safetensors', 'encoder.safetensors'],
  ])('groups embedding model labels without changing target model IDs: %s', (model, label) => {
    const target = session('candidate');
    target.engine = { ...target.engine!, embedding_model: model };
    expect(embeddingSessionLabel(target)).toBe(`candidate · ${label}`);
    expect(selectEmbeddingSession([target], 'answering', 'candidate')?.engine?.embedding_model).toBe(model);
    expect(embeddingSessionLabel({ ...target, engine: undefined, model })).toBe(`candidate · ${label}`);
  });
  it('prefers the answering session and never picks an arbitrary engine when multiple other targets are running', () => {
    const own = session('answering'); const other = session('other');
    expect(selectEmbeddingSession([other, own], 'answering', 'auto')).toBe(own);
    expect(selectEmbeddingSession([other, own], 'third', 'auto')).toBeUndefined();
    expect(selectEmbeddingSession([other], 'third', 'auto')).toBe(other);
    expect(selectEmbeddingSession([other, own], 'answering', 'other')).toBe(other);
    expect(selectEmbeddingSession([{ ...other, state: 'stopped' }], 'answering', 'other')).toBeUndefined();
    expect(selectEmbeddingSession([own], 'answering', 'lexical')).toBeUndefined();
  });
});
