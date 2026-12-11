/** Copyright The Closure Library Authors. SPDX-License-Identifier: Apache-2.0 */
/** Small collections used to keep the Java port's operations and method order visible. */
export class List<T> implements Iterable<T> {
  private items: T[];
  constructor(items: Iterable<T> = []) { this.items = [...items]; }
  size(): number { return this.items.length; }
  isEmpty(): boolean { return this.items.length === 0; }
  get(index: number): T { return this.items[index]; }
  add(value: T): void { this.items.push(value); }
  addAll(values: Iterable<T>): void;
  addAll(index: number, values: Iterable<T>): void;
  addAll(indexOrValues: number | Iterable<T>, values?: Iterable<T>): void {
    if (typeof indexOrValues === 'number') this.items.splice(indexOrValues, 0, ...values!);
    else this.items.push(...indexOrValues);
  }
  clear(): void { this.items.length = 0; }
  subList(start: number, end: number): List<T> {
    const view = new List(this.items.slice(start, end));
    view.clear = () => { this.items.splice(start, end - start); };
    return view;
  }
  [Symbol.iterator](): Iterator<T> { return this.items[Symbol.iterator](); }
}
export class StringMap<K, V> extends Map<K, V> {
  // Java callers explicitly test absent entries where they are optional.
  override get(key: K): V { return super.get(key)!; }
  put(key: K, value: V): void { this.set(key, value); }
  putAll(values: Iterable<[K, V]>): void { for (const [k, v] of values) this.set(k, v); }
  containsKey(key: K): boolean { return this.has(key); }
  keySet(): IterableIterator<K> { return this.keys(); }
  entrySet(): {getKey(): K; getValue(): V}[] {
    return [...this].map(([key, value]) => ({getKey: () => key, getValue: () => value}));
  }
  isEmpty(): boolean { return this.size === 0; }
}
export class RequestSet<T> extends Set<T> {
  isEmpty(): boolean { return this.size === 0; }
  contains(value: T): boolean { return this.has(value); }
  remove(value: T): boolean { return this.delete(value); }
}
export class StringBuilder {
  private value: string;
  constructor(value = '') { this.value = value; }
  append(value: unknown): this { this.value += String(value); return this; }
  length(): number { return this.value.length; }
  indexOf(value: string, start = 0): number { return this.value.indexOf(value, start); }
  substring(start: number, end?: number): string { return this.value.substring(start, end); }
  slice(start: number, end: number): string { return this.value.slice(start, end); }
  deletePrefix(count: number): void { this.value = this.value.slice(count); }
  toString(): string { return this.value; }
}

/** A live view preserves the mutable header/parameter/message objects of the JS API. */
export class LiveStringMap<V> extends StringMap<string, V> {
  constructor(readonly source: Record<string, V> | Map<string, V>) { super(); }
  override get size(): number { return this.source instanceof Map ? this.source.size : Object.keys(this.source).length; }
  override get(key: string): V { return this.source instanceof Map ? this.source.get(key)! : this.source[key]; }
  override has(key: string): boolean { return this.source instanceof Map ? this.source.has(key) : key in this.source; }
  override set(key: string, value: V): this {
    if (this.source instanceof Map) this.source.set(key, value);
    else this.source[key] = value;
    return this;
  }
  override delete(key: string): boolean {
    if (this.source instanceof Map) return this.source.delete(key);
    const exists = key in this.source;
    delete this.source[key];
    return exists;
  }
  override *keys(): MapIterator<string> { for (const [key] of this) yield key; }
  override *entries(): MapIterator<[string, V]> { yield* this[Symbol.iterator](); }
  override *[Symbol.iterator](): MapIterator<[string, V]> {
    if (this.source instanceof Map) yield* this.source;
    else yield* Object.entries(this.source);
  }
  override isEmpty(): boolean { return this.size === 0; }
}
