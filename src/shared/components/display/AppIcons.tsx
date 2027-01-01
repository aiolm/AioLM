/** The AioLM sailboat: its sails and hull use the GPU, VRAM and CPU graph colors. */
export function AioMark({ size = 25 }: { size?: number }) {
  return (
    <svg className="aiolm-mark" aria-hidden="true" width={(size * 48) / 51} height={size} viewBox="8 6 48 51">
      <path d="M34 6C46 16 53 29 55 42H34Z" fill="var(--color-logo)" />
      <path d="M30.5 16V42H12C17 32 23 23 30.5 16Z" fill="var(--color-vram)" />
      <path d="M8 46H56C54 53 48 57 42 57H22C15 57 10 53 8 46Z" fill="var(--color-cpu)" />
    </svg>
  );
}
