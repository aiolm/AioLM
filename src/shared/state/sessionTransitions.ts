import { notifySessionStatusChanged } from '../runtime/sessionEvents.ts';

/** Session lifecycle commands ask status views to re-read when they are issued
 * and when they settle, instead of waiting for the next poll. They lock nothing:
 * sessions load and unload independently, and the backend refuses only work
 * that touches the same model files or runtime. */
export async function withSessionTransition<T>(operation: () => Promise<T>): Promise<T> {
  notifySessionStatusChanged();
  try {
    return await operation();
  } finally {
    notifySessionStatusChanged();
  }
}
