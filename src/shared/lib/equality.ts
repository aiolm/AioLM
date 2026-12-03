/** Keys of a plain object or array whose own properties are all enumerable string keys. */
function dataKeys(value: object): string[] | undefined {
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return undefined;
  const keys = Object.keys(value);
  return Reflect.ownKeys(value).length === keys.length + (array ? 1 : 0) ? keys : undefined;
}

/** Equal configuration data, keeping key order, array length, and undefined and absent fields distinct. */
export function sameData(left: unknown, right: unknown): boolean {
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return Object.is(left, right);
  const keys = dataKeys(left);
  const other = dataKeys(right);
  if (!keys || !other || Array.isArray(left) !== Array.isArray(right) || (Array.isArray(left) && left.length !== (right as unknown[]).length)) return false;
  return keys.length === other.length && keys.every((key, index) => key === other[index]
    && sameData((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

/** Structural equality for plain JSON values without allocating serialized strings. */
export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => sameJsonValue(item, right[index]));
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  const rightKeys = Object.keys(rightObj);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(rightObj, key) && sameJsonValue(leftObj[key], rightObj[key]));
}
