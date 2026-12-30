/** Runtime JSON values cross the editor's JavaScript-number boundary before
 * they reach native validation. Refuse numbers that could silently change. */
export class JsonOptionNumberError extends Error {
  constructor() { super('JSON contains a number outside the editor range'); }
}

export function assertJsonOptionNumbers(value: unknown): void {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'number') {
      if (!Number.isFinite(current) || Number.isInteger(current) && !Number.isSafeInteger(current)) {
        throw new JsonOptionNumberError();
      }
    } else if (current !== null && typeof current === 'object') {
      for (const child of Object.values(current)) pending.push(child);
    }
  }
}

/** Native JSON parsing refuses 128 nested levels, and the settings around an
 * option value take a few of them. */
const MAX_JSON_OPTION_DEPTH = 100;

function assertJsonOptionDepth(value: unknown): void {
  const pending: [unknown, number][] = [[value, 1]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [current, depth] = next;
    if (current === null || typeof current !== 'object') continue;
    if (depth > MAX_JSON_OPTION_DEPTH) throw new RangeError('JSON is nested too deeply');
    for (const child of Object.values(current)) pending.push([child, depth + 1]);
  }
}

export function parseJsonOption(text: string): unknown {
  const value: unknown = JSON.parse(text);
  assertJsonOptionNumbers(value);
  // Parsing can accept more nesting than the editor or native IPC can encode.
  // Reject it before committing a value that would throw during rendering;
  // whether JSON.stringify itself throws depends on the JavaScript engine.
  assertJsonOptionDepth(value);
  return value;
}
