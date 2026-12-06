export type ConfigPatch<T extends object> = Partial<T> | ((current: T) => Partial<T>);

/** Extra context a single save carries to the backend or save wrappers. */
export interface ConfigSaveOptions {
  /** The model deletion record whose selection release this save is. */
  deletionRecord?: string;
  /** Skip profile library sync and execution memory caching for temporary release/rollback saves. */
  skipProfileSync?: boolean;
}

export function createConfigSaveQueue<T extends object>(
  getCurrent: () => T | null,
  publish: (value: T) => void,
  // `previous` is the settings `value` was made from, so the backend can apply
  // only this change over settings another process saved meanwhile.
  persist: (value: T, options: ConfigSaveOptions | undefined, previous: T) => Promise<T>,
  onFailure: (error: unknown) => void,
): (patch: ConfigPatch<T>, options?: ConfigSaveOptions) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();

  return (patch: ConfigPatch<T>, options?: ConfigSaveOptions) => {
    const operation = tail.catch(() => undefined).then(async () => {
      const previous = getCurrent();
      if (!previous) {
        const error = new Error("Configuration is still loading.");
        onFailure(error);
        throw error;
      }

      const resolvedPatch = typeof patch === "function" ? patch(previous) : patch;
      const next = { ...previous, ...resolvedPatch };
      publish(next);
      try {
        const saved = await persist(next, options, previous);
        publish(saved);
        return saved;
      } catch (error) {
        publish(previous);
        onFailure(error);
        throw error;
      }
    });
    tail = operation.catch(() => undefined);
    return operation;
  };
}
